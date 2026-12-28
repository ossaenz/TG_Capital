// ════════════════════════════════════════════════════════
// VIEW ROUTING
// ════════════════════════════════════════════════════════

const VIEW_RENDER = {
  dashboard: () => { renderDashboard(); renderDashCoach(); },
  performance: () => renderPerformance(),
  analytics: () => renderAnalytics(),
  insights: () => renderInsights(),
  positions: () => renderPositions(),
  closed: () => renderClosedPositions(),
  trades: () => renderTradeTable(),
  journal: () => renderJournal(),
  'journal-report': () => renderJournalReport(),
  cpa: () => renderCpaPackage(),
  reports: () => renderReports(),
  washsales: () => renderWashSales(),
  import: () => { renderImportHistory(); renderManualTradeList(); },
  audit: () => { populateAuditBatches(); renderAudit(); },
};
let currentView = 'dashboard';

function showView(id) {
  if (!VIEW_RENDER[id]) return;
  currentView = id;
  document.querySelectorAll('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + id));
  // exact match: 'journal' must not also light up 'journal-report'
  document.querySelectorAll('.nav-btn').forEach(b => {
    const on = (b.getAttribute('onclick') || '').includes(`showView('${id}')`);
    b.classList.toggle('active', on);
    on ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current');
  });
  document.getElementById('moreSheet')?.classList.remove('open');
  document.body.dataset.view = id;
  const title = document.querySelector(`.sidebar .nav-btn[onclick="showView('${id}')"]`)?.dataset.label || id;
  document.getElementById('pageTitle').textContent = title;
  document.title = `${title} · TGCapital`;
  if (location.hash.slice(1) !== id) history.pushState(null, '', '#' + id);   // Back, reload and bookmarks keep the page
  window.scrollTo(0, 0);
  VIEW_RENDER[id]();
}
window.addEventListener('popstate', () => window.showView(location.hash.slice(1) || 'dashboard'));

function toggleMoreMenu(force) {
  const s = document.getElementById('moreSheet');
  s.classList.toggle('open', force === undefined ? !s.classList.contains('open') : force);
}

/** Call after any change to db. Hidden views are skipped: showView() renders them when opened. */
function refreshAll() {
  invalidateTradeCaches();
  refreshPeriods();
  applyPerformanceDefaultYear();
  renderDashboard();               // also feeds the top bar shown on every page
  if (currentView === 'dashboard') renderDashCoach();
  else VIEW_RENDER[currentView]();
}

// Initial render
refreshAll();
showView(VIEW_RENDER[location.hash.slice(1)] ? location.hash.slice(1) : 'dashboard');
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeBackupModal(); });
updateDriveAutoToggleUI();
updateLocalDiskModeUI();
recoverDraft().finally(() => setTimeout(() => {
  maybeAutoConnectDriveOnLoad().catch(err => {
    setFsStatus('! Drive auto-connect failed: ' + err.message, 'var(--red)');
  });
}, 200));
