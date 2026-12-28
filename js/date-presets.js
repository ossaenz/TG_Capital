// Adds a "Range" preset dropdown (YTD, current year, last 30 days, ...) in front of every
// From/To date pair in the app, by id convention: <x>DateStart/<x>DateEnd or <x>DateFrom/<x>DateTo.
(function () {
  const iso = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const PRESETS = [
    ['', 'Range…'], ['all', 'All time'], ['ytd', 'Year to date'], ['year', 'Current year'], ['lastyear', 'Last year'],
    ['month', 'This month'], ['lastmonth', 'Last month'], ['quarter', 'This quarter'],
    ['30', 'Last 30 days'], ['90', 'Last 90 days'], ['365', 'Last 12 months'],
  ];
  function range(k) {
    const n = new Date(), y = n.getFullYear(), m = n.getMonth(), back = d => { const x = new Date(n); x.setDate(x.getDate() - d); return x; };
    switch (k) {
      case 'all': return ['', ''];
      case 'ytd': return [iso(new Date(y, 0, 1)), iso(n)];
      case 'year': return [iso(new Date(y, 0, 1)), iso(new Date(y, 11, 31))];
      case 'lastyear': return [iso(new Date(y - 1, 0, 1)), iso(new Date(y - 1, 11, 31))];
      case 'month': return [iso(new Date(y, m, 1)), iso(new Date(y, m + 1, 0))];
      case 'lastmonth': return [iso(new Date(y, m - 1, 1)), iso(new Date(y, m, 0))];
      case 'quarter': { const q = Math.floor(m / 3) * 3; return [iso(new Date(y, q, 1)), iso(new Date(y, q + 3, 0))]; }
      default: return [iso(back(+k)), iso(n)];
    }
  }
  function apply(sel, a, b, key) {
    if (!key) return;
    [a.value, b.value] = range(key);
    // Year dropdowns override dates in some views, so clear them first.
    const yr = document.getElementById(a.id.replace(/Date(Start|From)$/, 'YearSelect')) || document.getElementById(a.id.replace(/Date(Start|From)$/, 'Year'));
    if (yr && yr.tagName === 'SELECT') yr.value = '';
    if (a.id === 'dashboardDateStart') { applyDashboardFilter(); sel.value = ''; return; }
    [a, b].forEach(el => { el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
    sel.value = '';
  }
  function init() {
    document.querySelectorAll('input[type="date"]').forEach(a => {
      const m = a.id.match(/^(.*Date)(Start|From)$/);
      const b = m && document.getElementById(m[1] + (m[2] === 'Start' ? 'End' : 'To'));
      if (!b) return;
      const sel = document.createElement('select');
      sel.className = 'date-preset';
      sel.title = 'Quick date range';
      sel.innerHTML = PRESETS.map(([v, t]) => `<option value="${v}">${t}</option>`).join('');
      sel.onchange = () => apply(sel, a, b, sel.value);
      sel.setAttribute('aria-label', 'Quick date range');
      const label = a.previousElementSibling;
      if (!label || label.tagName !== 'LABEL') { a.before(sel); return; }
      const group = a.parentNode.cloneNode(false), title = label.cloneNode(false);   // same look as its neighbours
      title.textContent = 'Range'; title.htmlFor = sel.id = a.id + 'Preset';
      group.append(title, sel);
      a.parentNode.before(group);
    });
  }
  document.addEventListener('DOMContentLoaded', init);
})();
