function applyDashboardFilter() {
  const yearSel = document.getElementById('dashboardYearSelect').value;
  const startDate = document.getElementById('dashboardDateStart').value;
  const endDate = document.getElementById('dashboardDateEnd').value;
  
  if (yearSel) {
    dashboardDateStart = `${yearSel}-01-01`;
    dashboardDateEnd = `${yearSel}-12-31`;
  } else {
    dashboardDateStart = startDate || null;
    dashboardDateEnd = endDate || null;
  }
  
  updateDashboardFilterLabel();
  renderDashboard();
}

function resetDashboardFilter() {
  dashboardDateStart = null;
  dashboardDateEnd = null;
  document.getElementById('dashboardYearSelect').value = '';
  document.getElementById('dashboardDateStart').value = '';
  document.getElementById('dashboardDateEnd').value = '';
  updateDashboardFilterLabel();
  renderDashboard();
}

function updateDashboardFilterLabel() {
  const label = document.getElementById('dashboardFilterLabel');
  if (dashboardDateStart && dashboardDateEnd) {
    label.textContent = `Viewing: ${dashboardDateStart} to ${dashboardDateEnd}`;
  } else if (dashboardDateStart) {
    label.textContent = `Viewing: from ${dashboardDateStart}`;
  } else if (dashboardDateEnd) {
    label.textContent = `Viewing: until ${dashboardDateEnd}`;
  } else {
    label.textContent = 'Viewing: All Years';
  }
}

function setDashboardInstruments(instruments, btn) {
  dashboardInstruments = instruments;
  document.querySelectorAll('#dash-opts-only, #dash-all-inst').forEach(b => b.classList.remove('active'));
  if (btn) btn.classList.add('active');
  renderDashboard();
}


// ── Comparison with the previous period ─────────────────
/** Same span one year earlier for ranges starting Jan 1, else the equally long span just before. */
function previousRange(start, end) {
  const today = todayISO();
  if (!start || start > today) return null;
  if (!end || end > today) end = today;
  if (start.endsWith('-01-01') && start.slice(0, 4) === end.slice(0, 4)) {
    const y = Number(start.slice(0, 4)) - 1;
    return [`${y}-01-01`, `${y}${end.slice(4)}`];
  }
  const days = Math.round((Date.parse(end) - Date.parse(start)) / 86400000);
  return [addDaysISO(start, -days - 1), addDaysISO(start, -1)];
}

function realizedComparison(realized) {
  const prev = previousRange(dashboardDateStart, dashboardDateEnd);
  if (!prev) return dashboardDateStart ? '' : 'Pick a year or range to compare with the period before';
  const first = db.transactions.reduce((m, t) => (t.date && t.date < m ? t.date : m), '9999');
  if (first > prev[1]) return `No earlier data to compare (ledger starts ${first})`;
  const before = computeStatsByDateRange(prev[0], prev[1]).realized, d = realized - before;
  return `${d >= 0 ? '▲' : '▼'} ${fmtSigned(d)} vs ${prev[0]} to ${prev[1]} (${fmt$(before)})` + (first > prev[0] ? ` · partial, ledger starts ${first}` : '');
}

// ── Needs attention ─────────────────────────────────────
function dashboardAlerts(openPositions) {
  const out = [], today = todayISO(), week = addDaysISO(today, 7);
  const add = (level, text, view, action) => out.push({ level, text, view, action });
  const n = (count, noun) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  if (!db.transactions.length) return out;
  const { unmatchedCloses, corporateEvents } = buildPositions();
  const opts = openPositions.filter(p => p.instrument === 'option' && p.expiry);
  const names = ps => [...new Set(ps.map(p => p.underlying))].slice(0, 4).join(', ');

  const stale = opts.filter(p => p.expiry < today);
  if (stale.length) add('high', `${n(stale.length, 'option position')} past expiry but still open (${names(stale)}). The closing rows are probably not imported yet.`, 'import', 'Import');
  const soon = opts.filter(p => p.expiry >= today && p.expiry <= week);
  if (soon.length) add('warn', `${n(soon.length, 'option position')} expiring within 7 days (${names(soon)}).`, 'positions', 'View');

  const puts = opts.filter(p => p.optionType === 'put' && p.direction === 'short' && p.expiry >= today);
  const exposure = {};
  for (const p of puts) exposure[p.underlying] = (exposure[p.underlying] || 0) + p.strike * p.qty * 100;
  const total = Object.values(exposure).reduce((a, b) => a + b, 0), top = Object.entries(exposure).sort((a, b) => b[1] - a[1])[0];
  if (puts.length >= 3 && top[1] / total >= 0.4) add('warn', `${top[0]} is ${fmtPct(top[1] / total, 0)} of your short-put assignment exposure (${fmt$(top[1])} of ${fmt$(total)}).`, 'positions', 'View');

  if (unmatchedCloses.length) add('warn', `${n(unmatchedCloses.length, 'closing row')} with no opening trade. P&L leaves these out, so totals are incomplete.`, 'audit', 'Fix');
  const review = corporateEvents.filter(e => !e.handled).length;
  if (review) add('warn', `${n(review, 'corporate action')} not applied to your lots. Check affected positions.`, 'audit', 'Review');
  const year = today.slice(0, 4), wash = detectWashSales(`${year}-01-01`, today);
  if (wash.length) add('info', `${n(wash.length, 'possible wash sale')} in ${year}, on ${fmt$(Math.abs(wash.reduce((s, f) => s + f.lossAmount, 0)))} of losses.`, 'washsales', 'Review');

  const last = storageMeta.lastBackupAt ? Math.floor((Date.now() - Date.parse(storageMeta.lastBackupAt)) / 86400000) : null;
  if (!storageMeta.driveFileId && (last === null || last >= 30)) add('info', last === null ? 'No backup downloaded from this browser yet.' : `Last backup was ${last} days ago.`, 'import', 'Back up');
  return out;
}

function renderDashAlerts(openPositions) {
  const list = document.getElementById('dashAlerts'), alerts = dashboardAlerts(openPositions);
  document.getElementById('dashAlertsMeta').textContent = alerts.length ? `${alerts.length} to review` : '';
  const LEVEL = { high: 'Urgent', warn: 'Check', info: 'Note' };   // words, so colour is never the only cue
  list.innerHTML = alerts.map(a => `<li class="alert-item"><span class="alert-tag ${a.level}">${LEVEL[a.level]}</span><span>${esc(a.text)}</span>
    <button class="btn btn-sm" type="button" onclick="showView('${a.view}')">${a.action}</button></li>`).join('')
    || `<li class="field-hint">${db.transactions.length ? 'Nothing needs attention.' : 'Import trades to get started.'}</li>`;
}

// ── Expiry ladder ───────────────────────────────────────
function renderExpiryLadder(openPositions) {
  const today = todayISO(), rows = expiryLadder(openPositions, today), shown = rows.slice(0, 8);
  const whole = v => '$' + Math.round(v).toLocaleString('en-US'), max = Math.max(...rows.map(r => r.cash), 1);
  const total = rows.reduce((s, r) => s + r.cash, 0), later = rows.slice(8);
  document.getElementById('ladderMeta').textContent = rows.length ? `${whole(total)} needed if every short put is assigned` : '';
  document.getElementById('expiryLadder').innerHTML = shown.map(r => {
    const days = Math.round((Date.parse(r.expiry) - Date.parse(today)) / 86400000);
    const date = new Date(r.expiry + 'T00:00:00').toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    return `<li class="ladder-row${days <= 7 ? ' soon' : ''}">
      <div class="ladder-when"><strong>${date}</strong><span>${days === 0 ? 'Today' : days === 1 ? '1 day' : days + ' days'}</span></div>
      <div class="ladder-what"><div class="ladder-bar" style="width:${(r.cash / max * 100).toFixed(1)}%" aria-hidden="true">${r.contracts.filter(c => c.cash).map(c => `<i style="flex:${c.cash}"></i>`).join('')}</div>
        <span>${r.contracts.map(c => esc(c.label) + (c.qty > 1 ? ` ×${c.qty}` : '')).join(', ')}</span></div>
      <div class="ladder-cash">${r.cash ? `<strong>${whole(r.cash)}</strong>` : ''}${r.shares ? `<span>${r.shares.toLocaleString('en-US')} shares owed</span>` : ''}</div></li>`;
  }).join('') + (later.length ? `<li class="field-hint">${later.length} later expiration${later.length === 1 ? '' : 's'}: ${whole(later.reduce((s, r) => s + r.cash, 0))}</li>` : '')
    || '<li class="field-hint">No short options ahead. Open puts and calls appear here by expiration date.</li>';
}

// ── Drill-downs: open the detail page with the dashboard's own range ──
function drillClosed(filter, symbol = '') {
  document.getElementById('closedYearSelect').value = '';
  document.getElementById('closedDateStart').value = dashboardDateStart || '';
  document.getElementById('closedDateEnd').value = dashboardDateEnd || '';
  document.getElementById('closedSearch').value = symbol;
  applyClosedFilter();
  filterClosed(filter, document.querySelector(`#view-closed .filter-btn[onclick*="'${filter}'"]`));
  showView('closed');
}
function drillRealized(symbol = '') {
  if (dashboardInstruments === 'options-only') return drillClosed('all', symbol);
  document.getElementById('rptDateFrom').value = dashboardDateStart || '';   // Closed Trades lists options only; Reports has both
  document.getElementById('rptDateTo').value = dashboardDateEnd || '';
  document.getElementById('rptTicker').value = symbol;
  showView('reports');
}

function renderDashboard() {
  const stats = computeStatsByDateRange(dashboardDateStart, dashboardDateEnd);
  const {
    realized, fees, premiumCollected, winRate, openPositions, closedTrades, optionClosed, washFlags,
    optionPnl, stockPnl, dividendTotal, interestTotal, dividendCount,
    expiredTrades, btcTrades, assignedTrades, expiredPnl, btcPnl,
    assignedPuts, assignedCalls, effectiveCostBasis,
    profitFactor, avgHoldDays, bestTrade, worstTrade, premiumAtRisk,
    avgWin, avgLoss,
    taxOptions, taxOptionsBase, effectiveOptRate, sec1256Pnl, equityOptPnl,
    taxStock, STCG_RATE, SEC1256_RATE,
    taxDivTotal, taxDivBase, taxDivQual, taxDivNonQual, qualDivs, nonQualDivs, effectiveDivRate, LTCG_RATE,
  } = stats;

  const set = (id, val) => { const el = document.getElementById(id); if (el) el.textContent = val; };
  const setColor = (id, color) => { const el = document.getElementById(id); if (el) el.style.color = color; };

  // ── GROUP 1: P&L Summary ──────────────────────────────
  const instLabel = dashboardInstruments === 'all' ? 'Options, stock, dividends and interest'
    : 'Closed options only' + (stockPnl ? ` · stock/ETF ${fmtSigned(stockPnl)} not included` : '');
  const realizedEl = document.getElementById('kpi-realized');
  realizedEl.textContent = fmt$(realized);
  realizedEl.className   = 'dash-kpi-value lg pos ' + pnlClass(realized);
  set('kpi-realized-sub', instLabel);
  set('kpi-realized-cmp', realizedComparison(realized));
  renderDashAlerts(openPositions);
  renderExpiryLadder(openPositions);

  // P&L breakdown sub-row — show in all-instruments mode; hide in options-only
  const breakdownEl = document.getElementById('kpi-pnl-breakdown');
  if (breakdownEl) breakdownEl.style.display = dashboardInstruments === 'all' ? '' : 'none';
  const optPnlEl = document.getElementById('kpi-opt-pnl');
  if (optPnlEl) { optPnlEl.textContent = fmt$(optionPnl); optPnlEl.style.color = optionPnl >= 0 ? 'var(--green)' : 'var(--red)'; }
  const stkPnlEl = document.getElementById('kpi-stk-pnl');
  if (stkPnlEl) { stkPnlEl.textContent = fmt$(stockPnl); stkPnlEl.style.color = stockPnl >= 0 ? 'var(--green)' : 'var(--red)'; }
  const divPnlEl = document.getElementById('kpi-div-pnl');
  if (divPnlEl) { divPnlEl.textContent = fmt$(dividendTotal); divPnlEl.style.color = dividendTotal >= 0 ? 'var(--teal)' : 'var(--red)'; }
  const intPnlEl = document.getElementById('kpi-int-pnl');
  if (intPnlEl) { intPnlEl.textContent = fmt$(interestTotal); intPnlEl.style.color = 'var(--teal)'; }

  set('kpi-premium', fmt$(premiumCollected));
  const feesEl = document.getElementById('kpi-fees');
  feesEl.textContent = fmt$(-fees);
  feesEl.className = 'dash-kpi-value pos r';

  const incomeTotal = dividendTotal + interestTotal;
  const incomeEl = document.getElementById('kpi-income');
  incomeEl.textContent = fmt$(incomeTotal);
  incomeEl.style.color = incomeTotal >= 0 ? 'var(--teal)' : 'var(--red)';
  set('kpi-income-sub', dividendCount > 0 ? `${dividendCount} events` : 'No events in period');

  // ── Tax estimate tiles ─────────────────────────────────
  const taxOptEl = document.getElementById('kpi-tax-options');
  if (taxOptionsBase > 0) {
    taxOptEl.textContent = fmt$(taxOptions);
    taxOptEl.style.color = '';
  } else {
    taxOptEl.textContent = optionPnl <= 0 ? 'No gain' : '—';
    taxOptEl.style.color = 'var(--text2)';
  }
  set('kpi-tax-options-rate', (effectiveOptRate * 100).toFixed(1) + '%');
  set('kpi-tax-options-base', fmt$(taxOptionsBase));
  // Note line: mention Sec 1256 if any detected, otherwise plain STCG
  set('kpi-tax-options-note', sec1256Pnl > 0
    ? `${(STCG_RATE * 100).toFixed(0)}% STCG · Sec.1256 ${(SEC1256_RATE * 100).toFixed(1)}% blended`
    : `${(STCG_RATE * 100).toFixed(0)}% short-term (ordinary income)`);

  const taxStkEl = document.getElementById('kpi-tax-stock');
  if (stockPnl > 0) {
    taxStkEl.textContent = fmt$(taxStock);
    taxStkEl.style.color = '';
  } else {
    taxStkEl.textContent = stockPnl <= 0 ? 'No gain' : '—';
    taxStkEl.style.color = 'var(--text2)';
  }
  set('kpi-tax-stock-rate', (STCG_RATE * 100).toFixed(0) + '%');
  set('kpi-tax-stock-base', fmt$(stockPnl > 0 ? stockPnl : 0));

  // ── Dividend tax tile ──────────────────────────────────
  const taxDivEl = document.getElementById('kpi-tax-div');
  if (taxDivBase > 0) {
    taxDivEl.textContent = fmt$(taxDivTotal);
    taxDivEl.style.color = '';
  } else {
    taxDivEl.textContent = (dividendTotal <= 0) ? 'No gain' : '—';
    taxDivEl.style.color = 'var(--text2)';
  }
  // Sub-row: show qualified and non-qualified amounts separately
  const qualEl = document.getElementById('kpi-tax-div-qual');
  if (qualEl) {
    qualEl.textContent = qualDivs > 0 ? fmt$(taxDivQual) : '—';
    qualEl.style.color = qualDivs > 0 ? 'var(--red)' : 'var(--text2)';
  }
  const nonQualEl = document.getElementById('kpi-tax-div-nonqual');
  if (nonQualEl) {
    nonQualEl.textContent = nonQualDivs > 0 ? fmt$(taxDivNonQual) : '—';
    nonQualEl.style.color = nonQualDivs > 0 ? 'var(--red)' : 'var(--text2)';
  }
  set('kpi-tax-div-note',
    qualDivs > 0 && nonQualDivs > 0
      ? `${fmt$(qualDivs)} qual (${(LTCG_RATE*100).toFixed(0)}%) · ${fmt$(nonQualDivs)} non-qual (${(STCG_RATE*100).toFixed(0)}%)`
      : qualDivs > 0
      ? `${fmt$(qualDivs)} qualified · ${(LTCG_RATE*100).toFixed(0)}% rate`
      : nonQualDivs > 0
      ? `${fmt$(nonQualDivs)} non-qualified · ${(STCG_RATE*100).toFixed(0)}% rate`
      : 'No dividend income in period'
  );

  // ── GROUP 2: Options Performance ──────────────────────
  const wrEl = document.getElementById('kpi-wr');
  wrEl.textContent = winRate !== null ? (winRate * 100).toFixed(1) + '%' : '—';
  wrEl.style.color = winRate === null ? 'var(--text2)' : '';
  set('kpi-wr-sub', optionClosed.length > 0 ? `${optionClosed.filter(t=>(t.netPnl||0)>0).length} won, ${optionClosed.filter(t=>(t.netPnl||0)<0).length} lost of ${optionClosed.length}` : 'No closed trades');

  const pfEl = document.getElementById('kpi-pf');
  pfEl.textContent = profitFactor !== null ? profitFactor.toFixed(2) : '—';
  pfEl.style.color = profitFactor === null ? 'var(--text2)' : '';

  const avgWinEl = document.getElementById('kpi-avg-win');
  avgWinEl.textContent = avgWin ? fmt$(avgWin) : '—';
  avgWinEl.style.color = 'var(--green)';
  const avgLossEl = document.getElementById('kpi-avg-loss');
  avgLossEl.textContent = avgLoss ? fmt$(avgLoss) : '—';
  avgLossEl.style.color = 'var(--red)';

  const holdEl = document.getElementById('kpi-hold');
  holdEl.textContent = avgHoldDays !== null ? Math.round(avgHoldDays) + 'd' : '—';
  holdEl.style.color = avgHoldDays !== null ? 'var(--purple)' : 'var(--text2)';

  const bestEl = document.getElementById('kpi-best');
  bestEl.textContent = bestTrade ? fmt$(bestTrade.netPnl) : '—';
  bestEl.style.color = bestTrade && (bestTrade.netPnl || 0) > 0 ? 'var(--green)' : 'var(--text2)';
  set('kpi-best-sub', bestTrade ? (bestTrade.underlying || bestTrade.symbol.split(' ')[0]) + ' · ' + (bestTrade.closeDate || '') : 'No trades');

  const worstEl = document.getElementById('kpi-worst');
  worstEl.textContent = worstTrade ? fmt$(worstTrade.netPnl) : '—';
  worstEl.style.color = worstTrade && (worstTrade.netPnl || 0) < 0 ? 'var(--red)' : 'var(--text2)';
  set('kpi-worst-sub', worstTrade ? (worstTrade.underlying || worstTrade.symbol.split(' ')[0]) + ' · ' + (worstTrade.closeDate || '') : 'No trades');

  // ── GROUP 3: How Options Closed ────────────────────────
  const total = optionClosed.length;
  const expiredPnlEl = document.getElementById('kpi-expired-pnl');
  expiredPnlEl.textContent = fmt$(expiredPnl);
  expiredPnlEl.style.color = expiredPnl >= 0 ? 'var(--green)' : 'var(--red)';
  set('kpi-expired-count', expiredTrades.length);
  set('kpi-expired-pct', total > 0 ? (expiredTrades.length / total * 100).toFixed(0) + '%' : '—');

  const btcPnlEl = document.getElementById('kpi-btc-pnl');
  btcPnlEl.textContent = fmt$(btcPnl);
  btcPnlEl.style.color = btcPnl >= 0 ? 'var(--green)' : 'var(--red)';
  set('kpi-btc-count', btcTrades.length);
  set('kpi-btc-pct', total > 0 ? (btcTrades.length / total * 100).toFixed(0) + '%' : '—');

  const asgnPutsEl = document.getElementById('kpi-asgn-puts');
  asgnPutsEl.textContent = assignedPuts.length;
  asgnPutsEl.style.color = assignedPuts.length > 0 ? 'var(--amber)' : 'var(--text2)';
  set('kpi-asgn-puts-sub', assignedPuts.length > 0
    ? `${assignedPuts.map(t => t.underlying || t.symbol.split(' ')[0]).filter((v,i,a)=>a.indexOf(v)===i).join(', ')}`
    : 'None in period');

  const asgnCallsEl = document.getElementById('kpi-asgn-calls');
  asgnCallsEl.textContent = assignedCalls.length;
  asgnCallsEl.style.color = assignedCalls.length > 0 ? 'var(--amber)' : 'var(--text2)';

  const cbEl = document.getElementById('kpi-cost-basis');
  cbEl.textContent = effectiveCostBasis > 0 ? fmt$(effectiveCostBasis) : assignedPuts.length === 0 ? '—' : '$0';
  cbEl.style.color = effectiveCostBasis > 0 ? 'var(--amber)' : 'var(--text2)';

  // ── GROUP 4: Exposure & Risk ───────────────────────────
  const openEl = document.getElementById('kpi-open');
  openEl.textContent = openPositions.length;
  openEl.style.color = openPositions.length > 0 ? '' : 'var(--text2)';

  const totalTradesEl = document.getElementById('kpi-total-trades');
  const totalTradesSubEl = document.getElementById('kpi-total-trades-sub');
  const totalTrades = dashboardInstruments === 'options-only' ? optionClosed.length : closedTrades.length;
  totalTradesEl.textContent = totalTrades;
  totalTradesEl.style.color = totalTrades > 0 ? 'var(--purple)' : 'var(--text2)';
  totalTradesSubEl.textContent = dashboardInstruments === 'options-only' ? 'Options closed' : 'All closed trades';

  // ── Edge metrics (expectancy, drawdown, payoff, streaks) — see js/stats.js ──
  const adv = tradeStats(optionClosed);
  const advSet = (id, text, color) => { const el = document.getElementById(id); if (el) { el.textContent = text; el.style.color = color || ''; } };
  advSet('kpi-expectancy', adv.n ? fmtSigned(adv.expectancy) : '—', adv.n ? (adv.expectancy >= 0 ? 'var(--green)' : 'var(--red)') : 'var(--text2)');
  set('kpi-expectancy-sub', adv.n ? `Avg $ per trade · ${adv.n} options trades` : 'No trades');
  advSet('kpi-maxdd', adv.n ? (adv.maxDrawdown ? fmtSigned(adv.maxDrawdown) : '$0.00') : '—', adv.maxDrawdown ? 'var(--red)' : 'var(--text2)');
  set('kpi-maxdd-sub', adv.maxDrawdown ? `${adv.maxDrawdownPeakDate} → ${adv.maxDrawdownTroughDate}` : (adv.n ? 'No drawdown in range' : 'Realized P&L, peak to trough'));
  advSet('kpi-payoff', adv.payoff ? adv.payoff.toFixed(2) : '—', adv.payoff ? (adv.payoff >= 1 ? 'var(--green)' : 'var(--amber)') : 'var(--text2)');
  set('kpi-payoff-sub', 'Avg win ÷ avg loss');
  advSet('kpi-streak', adv.n ? `${adv.maxWinStreak}W / ${adv.maxLossStreak}L` : '—', adv.n ? 'var(--purple)' : 'var(--text2)');
  set('kpi-streak-sub', 'Longest win / loss run');

  const expEl = document.getElementById('kpi-exposure');
  expEl.textContent = premiumAtRisk > 0 ? fmt$(premiumAtRisk) : '—';
  expEl.style.color = premiumAtRisk > 0 ? 'var(--amber)' : 'var(--text2)';

  const washEl = document.getElementById('kpi-wash');
  washEl.textContent = washFlags.length;
  washEl.style.color = washFlags.length > 0 ? 'var(--red)' : 'var(--text2)';

  // ── Topbar ─────────────────────────────────────────────
  document.getElementById('ts-realized').textContent = fmt$(realized);
  document.getElementById('ts-realized').className = 'tstat-val pos ' + pnlClass(realized);
  const scopeEl = document.getElementById('ts-realized-scope');
  if (scopeEl) scopeEl.textContent = dashboardInstruments === 'all' ? 'all instruments' : 'options only';
  document.getElementById('ts-open').textContent = openPositions.length;
  const isFiltered = !!(dashboardDateStart || dashboardDateEnd);
  const displayedTrades = dashboardInstruments === 'options-only' ? optionClosed : closedTrades;
  document.getElementById('ts-total').textContent = isFiltered ? displayedTrades.length : db.transactions.length;
  document.getElementById('ts-total-label').textContent = isFiltered ? 'Closed in Range' : 'Total Records';
  document.getElementById('ts-wr').textContent = winRate !== null ? (winRate * 100).toFixed(1) + '%' : '—';

  // ── Recent closed trades table ─────────────────────────
  let recentTrades = dashboardInstruments === 'options-only' ? optionClosed : closedTrades;
  const recent = [...recentTrades].sort((a, b) => (b.closeDate || '').localeCompare(a.closeDate || '')).slice(0, 30);
  const tbody = document.querySelector('#recentTable tbody');
  if (recent.length === 0) {
    tbody.innerHTML = '<tr class="empty-row"><td colspan="9">No closed trades yet.</td></tr>';
  } else {
    tbody.innerHTML = recent.map(t => {
      const viaBadge = t.via === 'expired'
        ? '<span class="badge badge-expired">Expired</span>'
        : t.via === 'assigned'
        ? (t.basisDeferred ? '<span class="badge badge-assigned">Assigned</span><br><span style="font-size:11px;color:var(--text2);">→ cost basis</span>' : '<span class="badge badge-assigned">Assigned</span>')
        : t.via === 'exercised'
        ? '<span class="badge badge-assigned">Called away</span>'
        : t.via === 'sold'
        ? '<span class="badge badge-stock">Sold</span>'
        : statusBadge('closed');
      const closedForLabel = t.via === 'expired'
        ? '<span style="color:var(--text2)">$0.00</span>'
        : t.closePrice != null
        ? fmt$(t.closePrice) + (t.via === 'assigned' ? ' (strike)' : t.instrument === 'option' ? '/contract' : '/share')
        : '—';
      return `<tr>
        <td>${t.closeDate || '—'}</td>
        <td><span style="font-family:var(--mono);font-weight:700">${esc(t.underlying || t.symbol.split(' ')[0])}</span>
          ${t.instrument === 'option' ? `<br><span style="font-size:11px;color:var(--text2);font-family:var(--mono)">${t.optionType === 'put' ? 'PUT' : 'CALL'} $${t.strike} exp ${t.expiry}</span>` : ''}
        </td>
        <td>${instBadge(t.instrument, t.optionType)}</td>
        <td>${t.openDate || '—'}</td>
        <td class="r"><span class="pos ${pnlClass(t.openCredit)}">${fmt$(t.openCredit || 0)}</span></td>
        <td class="r">${closedForLabel}</td>
        <td>${viaBadge}</td>
        <td class="r"><span style="color:var(--red)">${t.fees > 0 ? '-' + fmt$(t.fees) : '—'}</span></td>
        <td class="r"><span class="pos ${pnlClass(t.netPnl)}" style="font-weight:700">${fmt$(t.netPnl)}</span></td>
      </tr>`;
    }).join('');
  }

  // Toggle chart panel: show empty state when no data, open panel when data arrives
  const chartEmpty = document.getElementById('chartEmptyState');
  const chartContent = document.getElementById('chartContent');
  const chartsPanel = document.getElementById('chartsPanel');
  if (displayedTrades.length > 0) {
    if (chartEmpty) chartEmpty.style.display = 'none';
    if (chartContent) chartContent.style.display = '';
    if (chartsPanel && !chartsPanel.open) chartsPanel.open = true;
    renderCharts(displayedTrades);
  } else {
    if (chartEmpty) chartEmpty.style.display = '';
    if (chartContent) chartContent.style.display = 'none';
    set('pnlChartSub', '');
  }
}
