// ════════════════════════════════════════════════════════
// CHARTS
// ════════════════════════════════════════════════════════
let pnlChartInst = null, symbolChartInst = null, monthChartInst = null;
let performanceChartInst = null;
let performancePeriod = 'daily';
let performanceInstruments = 'options-only';
let performanceDateStart = null;
let performanceDateEnd = null;
let performanceSymbolFilter = '';
let performanceDefaultYearApplied = false;

// Dashboard filtering
let dashboardDateStart = null;
let dashboardDateEnd = null;
let dashboardInstruments = 'options-only';  // 'options-only' or 'all'

function populateYearSelects() {
  // Determine year range: from oldest data to current year
  const allDates = db.transactions.map(t => t.date).filter(Boolean);
  
  let minYear = new Date().getFullYear();
  let maxYear = new Date().getFullYear();
  
  if (allDates.length > 0) {
    const years = allDates.map(d => parseInt(d.substring(0, 4))).filter(y => !isNaN(y));
    if (years.length > 0) {
      minYear = Math.min(...years);
      maxYear = Math.max(...years);
    }
  }
  
  // Generate years from minYear to maxYear (inclusive), in descending order
  const years = [];
  for (let y = maxYear; y >= minYear; y--) {
    years.push(y);
  }
  
  // Populate both selects
  [document.getElementById('dashboardYearSelect'), document.getElementById('perfYearSelect'),
   document.getElementById('closedYearSelect'),   document.getElementById('tradeYearSelect'),
   document.getElementById('openYearSelect')].forEach(select => {
    if (!select) return;
    const current = select.value;   // rebuilding the list must not silently reset the user's choice
    while (select.options.length > 1) select.remove(1);
    
    // Add year options
    for (const year of years) {
      const option = document.createElement('option');
      option.value = String(year);
      option.textContent = String(year);
      select.appendChild(option);
    }
    select.value = current;
    if (select.selectedIndex < 0) select.value = '';
  });

  // Default Performance tab to the most recent year that has closed trade data
  if (!performanceDefaultYearApplied && years.length > 0) {
    const closedYears = new Set(
      (db.transactions || [])
        .map(t => (t.date || '').substring(0, 4))
        .filter(y => y)
    );
    // Pick the most recent year that has data; fall back to most recent year in dropdown
    const defaultYear = years.find(y => closedYears.has(String(y))) || years[0];
    const perfSel = document.getElementById('perfYearSelect');
    if (perfSel && defaultYear) {
      perfSel.value = String(defaultYear);
      performanceDateStart = `${defaultYear}-01-01`;
      performanceDateEnd = `${defaultYear}-12-31`;
      performanceDefaultYearApplied = true;
      updatePerformanceFilterLabel();
    }
  }
}

function renderCharts(closedTrades) {
  // P&L curve (cumulative, by date)
  const days = equitySeries(closedTrades);
  const pnlLabels = days.map(d => d.date), pnlData = days.map(d => +d.equity.toFixed(2));
  const cum = pnlData[pnlData.length - 1] || 0;

  destroyChart(pnlChartInst);
  const tc = themeColors();
  const color = cum >= 0 ? tc.green : tc.red;
  pnlChartInst = new Chart(document.getElementById('pnlChart'), {
    type: 'line',
    data: { labels: pnlLabels, datasets: [{ label: 'Cumulative P&L', data: pnlData, borderColor: color, backgroundColor: color + '22', fill: true, tension: 0.25, pointRadius: 0, pointHoverRadius: 4, borderWidth: 2 }] },
    options: chartOptions({ money: true, xTicks: 8 })
  });
  document.getElementById('pnlChartSub').textContent = pnlLabels.length ? `${pnlLabels[0]} → ${pnlLabels[pnlLabels.length - 1]}` : '—';

  // P&L by underlying
  const bySymbol = {};
  for (const t of closedTrades) {
    const k = t.symbol.trim().split(' ')[0];
    bySymbol[k] = (bySymbol[k] || 0) + (t.netPnl || 0);
  }
  const symEntries = Object.entries(bySymbol).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).slice(0, 10);

  destroyChart(symbolChartInst);
  const symVals = symEntries.map(e => parseFloat(e[1].toFixed(2)));
  symbolChartInst = new Chart(document.getElementById('symbolChart'), {
    type: 'bar',
    data: { labels: symEntries.map(e => e[0]), datasets: [{ data: symVals, borderWidth: 1, borderRadius: 3, ...pnlBarColors(symVals) }] },
    options: chartOptions({ money: true, extra: { onClick: (e, hits) => { if (hits.length) drillRealized(symEntries[hits[0].index][0]); } } })
  });

  const byMonth = {};
  for (const t of closedTrades) if (t.closeDate) byMonth[t.closeDate.slice(0, 7)] = (byMonth[t.closeDate.slice(0, 7)] || 0) + (t.netPnl || 0);
  const months = Object.keys(byMonth).sort().slice(-24), monthVals = months.map(m => +byMonth[m].toFixed(2));
  destroyChart(monthChartInst);
  monthChartInst = new Chart(document.getElementById('monthChart'), {
    type: 'bar',
    data: { labels: months.map(m => periodLabel(m, 'monthly')), datasets: [{ data: monthVals, borderWidth: 1, borderRadius: 3, ...pnlBarColors(monthVals) }] },
    options: chartOptions({ money: true, xTicks: 6 })
  });
}

function renderPerformanceChart(rows) {
  if (!rows || !rows.length) {
    if (performanceChartInst) performanceChartInst.destroy();
    performanceChartInst = null;
    return;
  }

  // Sort rows by period key to ensure chronological order
  const sorted = [...rows].sort((a, b) => a.key.localeCompare(b.key));
  
  // Build cumulative P&L and label
  let cumPnl = 0;
  const labels = sorted.map(r => periodLabel(r.key, performancePeriod));
  const cumulativeData = sorted.map(r => {
    cumPnl += r.pnl;
    return cumPnl;
  });
  
  const tc = themeColors();
  const endColor = cumPnl >= 0 ? tc.green : tc.red;

  destroyChart(performanceChartInst);
  performanceChartInst = new Chart(document.getElementById('performanceChart'), {
    type: 'line',
    data: {
      labels: labels,
      datasets: [{
        label: 'Cumulative P&L',
        data: cumulativeData,
        borderColor: endColor,
        backgroundColor: endColor + '22',
        fill: true,
        tension: 0.2,
        pointRadius: 0,
        pointHoverRadius: 4,
        borderWidth: 2
      }]
    },
    options: chartOptions({ money: true, xTicks: 10 })
  });
}
