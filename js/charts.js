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

/** Performance opens on the most recent year that has trades. */
function applyPerformanceDefaultYear() {
  if (performanceDefaultYearApplied || !db.transactions.length) return;
  const year = db.transactions.reduce((m, t) => (t.date > m ? t.date : m), '').slice(0, 4);
  if (!year) return;
  performanceDefaultYearApplied = true;
  performanceDateStart = `${year}-01-01`; performanceDateEnd = `${year}-12-31`;
  setPeriod('perfDate', performanceDateStart, performanceDateEnd);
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
