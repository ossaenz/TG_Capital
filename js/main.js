// ════════════════════════════════════════════════════════
// VIEW ROUTING
// ════════════════════════════════════════════════════════

function showView(id) {
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById('view-' + id).classList.add('active');
  document.querySelectorAll('.nav-btn').forEach(b => b.classList.remove('active'));
  // exact match: 'journal' must not also light up 'journal-report'
  document.querySelectorAll('.nav-btn').forEach(b => { if ((b.getAttribute('onclick') || '').includes(`showView('${id}')`)) b.classList.add('active'); });
  document.getElementById('moreSheet')?.classList.remove('open');
  window.scrollTo(0, 0);
  if (id === 'performance') renderPerformance();
  else if (id === 'positions') renderPositions();
  else if (id === 'closed') renderClosedPositions();
  else if (id === 'trades') renderTradeTable();
  else if (id === 'journal') renderJournal();
  else if (id === 'journal-report') renderJournalReport();
  else if (id === 'washsales') renderWashSales();
  else if (id === 'import') renderImportHistory();
  else if (id === 'audit') { populateAuditBatches(); renderAudit(); }
  else if (id === 'dashboard') renderDashboard();
  else if (id === 'reports') renderReports();
}

function toggleMoreMenu(force) {
  const s = document.getElementById('moreSheet');
  s.classList.toggle('open', force === undefined ? !s.classList.contains('open') : force);
}

function refreshAll() {
  populateYearSelects();
  renderDashboard();
  renderPerformance();
  renderClosedPositions();
  renderPositions();
  renderTradeTable();
  renderJournal();
  renderWashSales();
  renderImportHistory();
  populateAuditBatches();
  renderAudit();
  // Only re-render visible report tabs
  if (document.getElementById('view-journal-report')?.classList.contains('active')) renderJournalReport();
  if (document.getElementById('view-reports')?.classList.contains('active')) renderReports();
}


// Initial render
refreshAll();
updateDriveAutoToggleUI();
updateLocalDiskModeUI();
setTimeout(() => {
  maybeAutoConnectDriveOnLoad().catch(err => {
    setFsStatus('! Drive auto-connect failed: ' + err.message, 'var(--red)');
  });
}, 200);
