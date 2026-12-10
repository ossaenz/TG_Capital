// ════════════════════════════════════════════════════════
// ANALYTICS VIEW — stat strip, equity + drawdown, P&L by period,
// breakdowns (ticker / strategy / how closed / weekday) and a daily
// P&L calendar. All numbers come from stats.js on top of the same
// buildPositions() closed-trade set every other view uses.
// ════════════════════════════════════════════════════════

const an = {
  start: null, end: null,
  inst: 'options',          // 'options' | 'all'
  period: 'week',           // 'day' | 'week' | 'month'
  tab: 'ticker',            // breakdown dimension
  calMonth: null,           // 'YYYY-MM'
  selDay: null,
  charts: {},
};

const AN_BREAK_TBL = 'anBreakTable';
const AN_BREAK_COLS = [
  { key: 'key',   label: 'Group',    sortable: true, natural: 'asc' },
  { key: 'n',     label: 'Trades',   cls: 'r', sortable: true, natural: 'desc' },
  { key: 'wr',    label: 'Win %',    cls: 'r', sortable: true, natural: 'desc' },
  { key: 'aw',    label: 'Avg win',  cls: 'r', sortable: true, natural: 'desc' },
  { key: 'al',    label: 'Avg loss', cls: 'r', sortable: true, natural: 'asc' },
  { key: 'pf',    label: 'Profit factor', cls: 'r', sortable: true, natural: 'desc' },
  { key: 'net',   label: 'Net P&L',  cls: 'r', sortable: true, natural: 'desc' },
];
const AN_BREAK_SORT = {
  key: r => r.key, n: r => r.n, wr: r => r.winRate, aw: r => r.avgWin, al: r => r.avgLoss,
  pf: r => (r.profitFactor === Infinity ? 1e12 : r.profitFactor), net: r => r.net,
};
tblRegister(AN_BREAK_TBL, () => renderAnalyticsBreakdown(), { sortKey: 'net', sortDir: 'desc', pageSize: 15 });

// ── Data ────────────────────────────────────────────────
/** Closed trades for the instrument choice, ignoring the date range (calendar uses this). */
function anInstrumentTrades() {
  const { closedTrades } = buildPositions();
  return closedTrades.filter(t => an.inst === 'all' ? (t.instrument === 'option' || !!t.openDate) : t.instrument === 'option');
}
function anRangeTrades(all) {
  return all.filter(t => {
    const d = t.closeDate || '';
    if (an.start && d < an.start) return false;
    if (an.end && d > an.end) return false;
    return true;
  });
}

// ── Chart plumbing ──────────────────────────────────────
function anChart(key, canvasId, config, hasData) {
  destroyChart(an.charts[key]); an.charts[key] = null;
  const canvas = document.getElementById(canvasId);
  if (!canvas) return;
  const box = canvas.parentElement;
  let msg = box.querySelector('.chart-empty');
  if (!hasData) {
    if (!msg) { msg = document.createElement('div'); msg.className = 'chart-empty'; box.appendChild(msg); }
    msg.textContent = 'No closed trades in this range.';
    canvas.style.visibility = 'hidden';
    return;
  }
  if (msg) msg.remove();
  canvas.style.visibility = '';
  an.charts[key] = new Chart(canvas, config);
}

// ── Filters ─────────────────────────────────────────────
function anPopulateYears(all) {
  const sel = document.getElementById('anYearSelect'); if (!sel) return;
  const years = [...new Set(all.map(t => (t.closeDate || '').slice(0, 4)).filter(Boolean))].sort().reverse();
  const cur = sel.value;
  sel.innerHTML = '<option value="">All years</option>' + years.map(y => `<option value="${y}">${y}</option>`).join('');
  sel.value = years.includes(cur) ? cur : '';
}
function anReadFilters() {
  const yr = document.getElementById('anYearSelect').value;
  const s = document.getElementById('anDateStart').value, e = document.getElementById('anDateEnd').value;
  if (yr && !s && !e) { an.start = `${yr}-01-01`; an.end = `${yr}-12-31`; }
  else { an.start = s || null; an.end = e || null; }
}
function onAnalyticsFilter(src) {
  // Picking a year clears manual dates (and vice-versa) so the two never fight.
  if (src === 'year') { document.getElementById('anDateStart').value = ''; document.getElementById('anDateEnd').value = ''; }
  else if (src === 'dates') document.getElementById('anYearSelect').value = '';
  anReadFilters(); tblResetPage(AN_BREAK_TBL); renderAnalytics();
}
function resetAnalyticsFilter() {
  document.getElementById('anYearSelect').value = '';
  document.getElementById('anDateStart').value = ''; document.getElementById('anDateEnd').value = '';
  an.start = an.end = null; tblResetPage(AN_BREAK_TBL); renderAnalytics();
}
function setAnInst(v, btn) {
  an.inst = v;
  document.querySelectorAll('#anInstSeg button').forEach(b => { b.classList.toggle('active', b === btn); b.setAttribute('aria-pressed', b === btn); });
  an.calMonth = null; an.selDay = null; renderAnalytics();
}
function setAnPeriod(v) { an.period = v; renderAnalyticsPeriod(anRangeTrades(anInstrumentTrades())); document.querySelectorAll('#anPeriodSeg button').forEach(b => { const on = b.dataset.v === v; b.classList.toggle('active', on); b.setAttribute('aria-pressed', on); }); }
function setAnTab(v) {
  an.tab = v; tblResetPage(AN_BREAK_TBL);
  document.querySelectorAll('#anBreakTabs .tab').forEach(b => b.setAttribute('aria-selected', b.dataset.v === v));
  renderAnalyticsBreakdown();
}

// ── Main render ─────────────────────────────────────────
function renderAnalytics() {
  const root = document.getElementById('view-analytics'); if (!root) return;
  const all = anInstrumentTrades();
  anPopulateYears(all);
  const trades = anRangeTrades(all);
  const hasAny = all.length > 0;
  document.getElementById('anEmpty').hidden = hasAny;
  document.getElementById('anBody').hidden = !hasAny;
  if (!hasAny) { Object.keys(an.charts).forEach(k => { destroyChart(an.charts[k]); an.charts[k] = null; }); return; }

  renderAnalyticsStats(trades);
  renderAnalyticsEquity(trades);
  renderAnalyticsPeriod(trades);
  renderAnalyticsBreakdown(trades);
  renderAnalyticsCalendar(all);
}

function renderAnalyticsStats(trades) {
  const s = tradeStats(trades);
  const el = document.getElementById('anStats');
  if (!s.n) { el.innerHTML = '<div class="stat"><div class="stat-l">Trades</div><div class="stat-v">0</div><div class="stat-s">None in this range</div></div>'; return; }
  const pf = s.profitFactor === Infinity ? '∞' : s.profitFactor == null ? '—' : s.profitFactor.toFixed(2);
  const cls = v => (v > 0 ? 'g' : v < 0 ? 'r' : '');
  const tile = (cl, l, v, sub, vcls) => `<div class="stat ${cl}"><div class="stat-l">${l}</div><div class="stat-v ${vcls || ''}">${v}</div><div class="stat-s">${sub}</div></div>`;
  const dd = s.maxDrawdown ? `${fmtSigned(s.maxDrawdown)}` : '$0.00';
  const ddSub = s.maxDrawdown ? `${esc(s.maxDrawdownPeakDate)} → ${esc(s.maxDrawdownTroughDate)}` : 'No drawdown';
  el.innerHTML = [
    tile(cls(s.net), 'Net P&amp;L', fmtSigned(s.net), `${s.n} trades · after fees`, 'pos ' + pnlCls(s.net)),
    tile('b', 'Win rate', fmtPct(s.winRate), `${s.wins}W · ${s.losses}L${s.breakeven ? ' · ' + s.breakeven + ' BE' : ''}`),
    tile(s.profitFactor >= 1 ? 'g' : 'r', 'Profit factor', pf, 'Gross wins ÷ gross losses'),
    tile(cls(s.expectancy), 'Expectancy', fmtSigned(s.expectancy), 'Average $ per trade', 'pos ' + pnlCls(s.expectancy)),
    tile('g', 'Avg win', fmtSigned(s.avgWin), 'Per winning trade', 'pos g'),
    tile('r', 'Avg loss', fmtSigned(s.avgLoss), s.payoff ? `Payoff ratio ${s.payoff.toFixed(2)}` : 'Per losing trade', 'pos r'),
    tile('r', 'Max drawdown', dd, ddSub + ' · realized P&amp;L', 'pos ' + (s.maxDrawdown ? 'r' : 'n')),
    tile('g', 'Best trade', fmtSigned(s.best.netPnl), `${esc(tradeTicker(s.best))} · ${esc(s.best.closeDate)}`, 'pos g'),
    tile('r', 'Worst trade', fmtSigned(s.worst.netPnl), `${esc(tradeTicker(s.worst))} · ${esc(s.worst.closeDate)}`, 'pos ' + pnlCls(s.worst.netPnl)),
    tile('a', 'Streaks', `${s.maxWinStreak}W / ${s.maxLossStreak}L`, 'Longest win / loss run'),
  ].join('');
}

function renderAnalyticsEquity(trades) {
  const series = equitySeries(trades);
  const has = series.length > 0, tc = themeColors();
  const endColor = has && series[series.length - 1].equity < 0 ? tc.red : tc.green;
  const labels = series.map(r => r.date);
  const byDate = new Map(series.map(r => [r.date, r]));
  document.getElementById('anEquityCanvas').setAttribute('aria-label', has
    ? `Equity curve from ${labels[0]} to ${labels[labels.length - 1]}, ending at ${fmtSigned(series[series.length - 1].equity)}` : 'Equity curve (no data)');
  anChart('equity', 'anEquityCanvas', {
    type: 'line',
    data: { labels, datasets: [{ label: 'Cumulative realized P&L', data: series.map(r => +r.equity.toFixed(2)), borderColor: endColor, backgroundColor: endColor + '22', fill: true, tension: .15, pointRadius: 0, pointHoverRadius: 4, borderWidth: 2, stepped: false }] },
    options: chartOptions({ money: true, xTicks: 8, extra: { plugins: { tooltip: { callbacks: {
      label: c => ' Equity ' + fmtSigned(c.parsed.y),
      afterLabel: c => { const r = byDate.get(c.label); return r ? ` Day ${fmtSigned(r.pnl)} · ${r.n} trade${r.n === 1 ? '' : 's'}` : ''; } } } } } }),
  }, has);

  anChart('dd', 'anDdCanvas', {
    type: 'line',
    data: { labels, datasets: [{ label: 'Drawdown', data: series.map(r => +r.dd.toFixed(2)), borderColor: tc.red, backgroundColor: tc.red + '30', fill: true, tension: .15, pointRadius: 0, pointHoverRadius: 4, borderWidth: 1.5 }] },
    options: chartOptions({ money: true, xTicks: 6, extra: { scales: { y: { max: 0 } }, plugins: { tooltip: { callbacks: { label: c => ' Below peak by ' + fmtSigned(Math.abs(c.parsed.y)).replace('+', '') } } } } }),
  }, has);
}

function renderAnalyticsPeriod(trades) {
  const gran = { day: 'daily', week: 'weekly', month: 'monthly' }[an.period];
  const limit = { day: 60, week: 52, month: 36 }[an.period];
  const rows = bucketPerformance(trades, gran).sort((a, b) => a.key.localeCompare(b.key)).slice(-limit);
  const vals = rows.map(r => +r.pnl.toFixed(2));
  const note = document.getElementById('anPeriodNote');
  if (note) note.textContent = rows.length === limit ? `Showing the latest ${limit} ${an.period}s with closed trades.` : '';
  anChart('period', 'anPeriodCanvas', {
    type: 'bar',
    data: { labels: rows.map(r => periodLabel(r.key, gran)), datasets: [{ data: vals, borderWidth: 1, borderRadius: 3, ...pnlBarColors(vals) }] },
    options: chartOptions({ money: true, xTicks: 10, extra: { plugins: { tooltip: { callbacks: {
      label: c => ' ' + fmtSigned(c.parsed.y), afterLabel: c => { const r = rows[c.dataIndex]; return r ? ` ${r.count} trade${r.count === 1 ? '' : 's'} · ${r.wins}W/${r.losses}L` : ''; } } } } } }),
  }, rows.length > 0);
}

// ── Breakdown ───────────────────────────────────────────
let _anBreakCache = null;
function anGroups(trades) {
  const idx = journalIndex();
  const key = { ticker: tradeTicker, strategy: t => tradeStrategy(t, idx), how: tradeCloseType, weekday: tradeWeekday }[an.tab];
  let rows = groupStats(trades, key);
  if (an.tab === 'weekday') {
    const order = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
    rows = rows.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  }
  return rows;
}
function renderAnalyticsBreakdown(trades) {
  if (trades) _anBreakCache = trades; else trades = _anBreakCache || anRangeTrades(anInstrumentTrades());
  const rows = anGroups(trades);
  const label = { ticker: 'Ticker', strategy: 'Strategy', how: 'How closed', weekday: 'Weekday (close)' }[an.tab];

  // Chart: top 12 by absolute P&L (weekday keeps calendar order)
  const top = an.tab === 'weekday' ? rows : [...rows].sort((a, b) => Math.abs(b.net) - Math.abs(a.net)).slice(0, 12).sort((a, b) => b.net - a.net);
  const vals = top.map(r => +r.net.toFixed(2));
  anChart('break', 'anBreakCanvas', {
    type: 'bar',
    data: { labels: top.map(r => r.key), datasets: [{ data: vals, borderWidth: 1, borderRadius: 3, ...pnlBarColors(vals) }] },
    options: chartOptions({ money: true, indexAxis: an.tab === 'weekday' ? 'x' : 'y', extra: { plugins: { tooltip: { callbacks: {
      label: c => ' ' + fmtSigned(c.parsed[an.tab === 'weekday' ? 'y' : 'x']),
      afterLabel: c => { const r = top[c.dataIndex]; return r ? ` ${r.n} trades · ${fmtPct(r.winRate, 0)} win` : ''; } } } } } }),
  }, rows.length > 0);

  // Table (sortable + paged)
  const sorted = tblSortRows(rows, AN_BREAK_TBL, AN_BREAK_SORT);
  const info = tblSlice(sorted, AN_BREAK_TBL);
  const cols = AN_BREAK_COLS.map((c, i) => i === 0 ? { ...c, label } : c);
  const table = document.getElementById(AN_BREAK_TBL);
  table.querySelector('thead').innerHTML = tblHead(AN_BREAK_TBL, cols);
  table.querySelector('tbody').innerHTML = info.rows.map(r => {
    const pf = r.profitFactor === Infinity ? '∞' : r.profitFactor == null ? '—' : r.profitFactor.toFixed(2);
    return `<tr><td style="font-family:var(--font-ui);font-weight:600">${esc(r.key)}</td><td class="r">${r.n}</td><td class="r">${fmtPct(r.winRate, 0)}</td>
      <td class="r"><span class="pos g">${fmtSigned(r.avgWin)}</span></td><td class="r"><span class="pos r">${r.avgLoss ? fmtSigned(r.avgLoss) : '—'}</span></td>
      <td class="r">${pf}</td><td class="r"><span class="pos ${pnlCls(r.net)}">${fmtSigned(r.net)}</span></td></tr>`;
  }).join('') || '<tr class="empty-row"><td colspan="7">No closed trades in this range.</td></tr>';
  document.getElementById('anBreakPager').innerHTML = tblPager(AN_BREAK_TBL, info, 'groups');
  document.getElementById('anBreakNote').textContent = an.tab === 'strategy'
    ? 'Strategy comes from your journal tag on the closing (or opening) entry; untagged trades use the auto-detected strategy. Re-tag in Trade Journal to change it.' : '';
}

// ── Calendar ────────────────────────────────────────────
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function calSigned(v) { // compact, signed: +$1.2k / −$340
  const a = Math.abs(v);
  const s = a >= 1000 ? '$' + (a / 1000).toFixed(a >= 10000 ? 0 : 1) + 'k' : '$' + Math.round(a);
  return (v < 0 ? '−' : '+') + s;
}
function calStep(delta) {
  const [y, m] = an.calMonth.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  an.calMonth = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`; an.selDay = null;
  renderAnalyticsCalendar(anInstrumentTrades());
}
function calToday() { an.calMonth = todayISO().slice(0, 7); an.selDay = null; renderAnalyticsCalendar(anInstrumentTrades()); }
function calSelect(iso) { an.selDay = an.selDay === iso ? null : iso; renderAnalyticsCalendar(anInstrumentTrades()); }

function renderAnalyticsCalendar(all) {
  const map = dailyPnlMap(all);
  if (!an.calMonth) {
    const latest = [...map.keys()].sort().pop();
    an.calMonth = (latest || todayISO()).slice(0, 7);
  }
  const [y, m] = an.calMonth.split('-').map(Number);
  const first = new Date(y, m - 1, 1), daysIn = new Date(y, m, 0).getDate(), lead = first.getDay();
  const today = todayISO();
  const mp = `${an.calMonth}-`;
  let monthNet = 0, upDays = 0, downDays = 0, maxAbs = 0, bestDay = null;
  for (let d = 1; d <= daysIn; d++) {
    const r = map.get(mp + String(d).padStart(2, '0')); if (!r) continue;
    monthNet += r.pnl; maxAbs = Math.max(maxAbs, Math.abs(r.pnl));
    if (r.pnl > 0) upDays++; else if (r.pnl < 0) downDays++;
    if (!bestDay || r.pnl > bestDay.pnl) bestDay = { d, pnl: r.pnl };
  }
  document.getElementById('calTitle').textContent = `${MONTHS[m - 1]} ${y}`;
  document.getElementById('calSummary').innerHTML = `<span class="pos ${pnlCls(monthNet)}">${fmtSigned(monthNet)}</span> · ${upDays} green / ${downDays} red day${upDays + downDays === 1 ? '' : 's'}`;

  const cells = [], weekTotals = [];
  let weekNet = 0, weekHas = false, col = 0;
  const flushWeek = () => {
    cells.push(`<div class="cal-cell wk" role="cell" aria-label="Week total">${weekHas
      ? `<span class="cal-d">Week</span><span class="cal-v pos ${pnlCls(weekNet)}">${calSigned(weekNet)}</span>` : '<span class="cal-d">Week</span><span class="cal-v" style="color:var(--c-text-2)">—</span>'}</div>`);
    weekTotals.push(weekHas ? weekNet : null); weekNet = 0; weekHas = false; col = 0;
  };
  for (let i = 0; i < lead; i++) { cells.push('<div class="cal-cell blank" aria-hidden="true"></div>'); col++; }
  for (let d = 1; d <= daysIn; d++) {
    const iso = mp + String(d).padStart(2, '0');
    const r = map.get(iso);
    const cls = ['cal-cell']; if (iso === today) cls.push('today'); if (iso === an.selDay) cls.push('sel');
    if (r) {
      cls.push('has', r.pnl > 0 ? 'up' : r.pnl < 0 ? 'down' : '');
      const inten = maxAbs ? Math.max(.25, Math.abs(r.pnl) / maxAbs) : .25;
      weekNet += r.pnl; weekHas = true;
      cells.push(`<button type="button" class="${cls.join(' ')}" style="--i:${inten.toFixed(2)}" onclick="calSelect('${iso}')" aria-pressed="${iso === an.selDay}" aria-label="${MONTHS[m - 1]} ${d}: ${fmtSigned(r.pnl)}, ${r.n} trade${r.n === 1 ? '' : 's'}">
        <span class="cal-d">${d}</span><span class="cal-v">${calSigned(r.pnl)}</span><span class="cal-n">${r.n} trade${r.n === 1 ? '' : 's'}</span></button>`);
    } else {
      cells.push(`<div class="${cls.join(' ')}"><span class="cal-d">${d}</span></div>`);
    }
    col++; if (col === 7) flushWeek();
  }
  if (col > 0) { while (col < 7) { cells.push('<div class="cal-cell blank" aria-hidden="true"></div>'); col++; } flushWeek(); }

  const dows = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map(x => `<div class="cal-dow">${x}</div>`).join('') + '<div class="cal-dow cal-wk-h">Week</div>';
  document.getElementById('calGrid').innerHTML = dows + cells.join('');
  document.getElementById('calWeeksM').innerHTML = 'Weeks: ' + weekTotals.map((w, i) => `W${i + 1} <span class="pos ${w == null ? 'n' : pnlCls(w)}">${w == null ? '—' : calSigned(w)}</span>`).join(' · ');

  // Day detail
  const det = document.getElementById('calDetail');
  const r = an.selDay ? map.get(an.selDay) : null;
  if (!r) { det.innerHTML = ''; det.hidden = true; return; }
  det.hidden = false;
  const idx = journalIndex();
  det.innerHTML = `<div class="an-card-title" style="margin-bottom:8px">${esc(an.selDay)} · ${fmtSigned(r.pnl)} · ${r.n} trade${r.n === 1 ? '' : 's'} (${r.wins}W/${r.losses}L)</div>
    <div class="tbl-wrap"><table><thead><tr><th>Contract</th><th>Strategy</th><th>How closed</th><th class="r">Opened</th><th class="r">Net P&amp;L</th></tr></thead><tbody>` +
    r.trades.sort((a, b) => (b.netPnl || 0) - (a.netPnl || 0)).map(t => `<tr><td style="font-weight:700">${esc(t.symbol)}</td><td style="font-family:var(--font-ui)">${esc(tradeStrategy(t, idx))}</td><td style="font-family:var(--font-ui)">${esc(tradeCloseType(t))}</td><td class="r">${esc(t.openDate || '—')}</td><td class="r"><span class="pos ${pnlCls(t.netPnl)}">${fmtSigned(t.netPnl || 0)}</span></td></tr>`).join('') + '</tbody></table></div>';
}
